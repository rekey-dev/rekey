/**
 * Can the Rekey checkout page take a payment for this Application, in test
 * mode and in live mode? Eight checks, each with a fix that names a real
 * panel field, env var or action.
 *
 * The same checks serve two callers. The panel's preflight runs all eight for
 * every provider the geo router can pick, in the column of that provider's
 * credential mode. The per-checkout guard runs the critical ones (1 to 6) for
 * the one provider and plan a checkout resolved to, and a FAIL there falls
 * back to the provider's page or refuses, per the Application's setting.
 */

import type { Application, Plan } from '@prisma/client';
import type { CheckoutReadiness, CheckoutReadinessCheck } from '@rekey.dev/shared-types';
import { prisma } from '../../../lib/prisma.js';
import { env } from '../../../config/env.js';
import { publicApiOrigin } from '../../../lib/public-api-origin.js';
import { registeredOrigins } from '../../../lib/app-url.js';
import { billingCredentialsService, type BillingMode, type BillingProviderName } from '../credentials.service.js';
import { getModule } from '../providers/registry.js';
import { isOneTimePlan } from '../plan-kind.js';
import { WITH_DEFAULT_PRICE, withDefaultPrices, type PlanWithDefaultPrice } from '../../plans/default-price.js';
import type { ReadinessPlan } from '../../plans/plan-readiness.js';
import type { PricedPlan } from '../providers/types.js';
import { planCheckoutReadiness } from '../../plans/plan-readiness.js';
import { checkReturnUrls } from '../checkout-return-url.js';
import { probePortal, type ProbeResult } from './portal-probe.js';
import { stripePublishableKeyFailure } from './stripe-readiness.js';
import { razorpayKeyIdCheck } from './razorpay-readiness.js';
import { label, modeWord, pass, type Kind } from './readiness-shared.js';
import { noCurrencyCheck } from './readiness-currencies.js';
import { latestVerifiedWebhook, lookUpWebhook, secretsSavedAt, webhookCheck, webhookStoredCheck } from './readiness-webhook.js';

export { webhookCheck };

type Check = CheckoutReadinessCheck;

const PROBE_REFRESH_MS = 5 * 60 * 1000;

const KILL_SWITCH_FIX =
  'The deployment has switched the Rekey checkout page off (CHECKOUT_EMBEDDED_ENABLED=false). Remove that setting from the API environment and restart it.';

function other(mode: BillingMode): BillingMode {
  return mode === 'live' ? 'test' : 'live';
}


/** The stored probe result, or null when none has run. */
export function storedProbe(app: Pick<Application, 'checkoutReadiness'>): ProbeResult | null {
  const stored = (app.checkoutReadiness ?? null) as { probe?: ProbeResult } | null;
  return stored?.probe ?? null;
}

function apiUrl(): string {
  return publicApiOrigin() ?? env.API_URL ?? 'this deployment';
}

/** Check 1: the portal probe, as last run. */
export function portalCheck(probe: ProbeResult | null): Check {
  if (!env.CHECKOUT_EMBEDDED_ENABLED) {
    return { id: 'portal', provider: null, status: 'FAIL', message: 'The Rekey checkout page is switched off on this deployment.', fix: KILL_SWITCH_FIX };
  }
  if (probe === null) {
    return {
      id: 'portal',
      provider: null,
      status: 'FAIL',
      message: 'Rekey has not checked the checkout page for this product yet.',
      fix: 'Run the checks in Panel → your product → Settings → Billing setup → Checkout page.',
    };
  }
  return { id: 'portal', provider: null, status: probe.status, message: probe.message, fix: probe.fix };
}

/** Check 2: the provider can take this flow on the page; the mode agrees with the environment. */
export function providerCheck(
  provider: BillingProviderName,
  mode: BillingMode,
  kinds: ReadonlySet<Kind>,
  environment: Application['environment'],
  forPreflight: boolean,
  proven = true,
): Check {
  const support = getModule(provider)?.capabilities.embeddedCheckout;
  const missing = [...kinds].filter((k) => (k === 'recurring' ? support?.recurring !== true : support?.oneTime !== true));
  if (missing.length > 0) {
    const what = missing.map((k) => (k === 'recurring' ? 'subscriptions' : 'one-time purchases')).join(' or ');
    return {
      id: 'provider',
      provider,
      status: 'FAIL',
      message: `The Rekey checkout page cannot take ${what} through ${label(provider)} yet.`,
      fix: `Keep the provider's page for this product, or disable ${label(provider)} in Panel → your product → Settings → Billing setup → Providers so buyers are routed to a provider the page supports.`,
    };
  }
  if (forPreflight && mode === 'test' && environment === 'PRODUCTION') {
    return {
      id: 'provider',
      provider,
      status: 'WARN',
      message: `This live product has ${label(provider)} test keys. Buyers will see the test-mode banner and no money moves.`,
      fix: `Add live credentials in Panel → your product → Settings → Billing setup → Providers when you are ready to charge, and confirm the declared mode of the ${label(provider)} credentials is right.`,
    };
  }
  if (forPreflight && mode === 'live' && environment !== 'PRODUCTION') {
    return {
      id: 'provider',
      provider,
      status: 'WARN',
      message: `This ${environmentWord(environment)} product has live ${label(provider)} keys, so its checkouts move real money.`,
      fix: `Use test keys for a ${environmentWord(environment)} product, or confirm the declared mode of the ${label(provider)} credentials in Panel → your product → Settings → Billing setup → Providers.`,
    };
  }
  if (forPreflight && !proven) {
    const registers = provider === 'stripe';
    return {
      id: 'provider',
      provider,
      status: 'WARN',
      message: registers
        ? `Rekey has not yet seen these ${modeWord(mode)} ${label(provider)} credentials work: no plan is registered with them, and no checkout, subscription, payment or verified webhook has been recorded since they were saved.`
        : `Rekey has not yet seen these ${modeWord(mode)} ${label(provider)} credentials work: no checkout, subscription, payment or verified webhook has been recorded since they were saved.`,
      fix: registers
        ? `Register a plan (Panel → your product → Products and pricing → Plans → Register) or complete one ${modeWord(mode)} checkout on the provider's page. If either is refused, correct the credentials in Panel → your product → Settings → Billing setup → Providers.`
        : `Complete one ${modeWord(mode)} checkout on the provider's page. If it is refused, correct the credentials in Panel → your product → Settings → Billing setup → Providers.`,
    };
  }
  return pass('provider', provider, `${label(provider)} can take this product's checkouts on the Rekey page.`);
}

/**
 * Whether these credentials have been seen working: a plan registered with the
 * provider in this mode, or, since the secret or mode last changed, a checkout
 * session opened in this mode, a subscription or payment through the
 * provider, or a verified webhook. Subscriptions and payments carry no mode;
 * the credential holds one mode at a time, so rows since its mode last changed
 * are in that mode. Saving credentials checks their shape only, so without
 * this a random key passed the provider check.
 */
async function providerProven(applicationId: string, provider: BillingProviderName, mode: BillingMode): Promise<boolean> {
  const plans = await prisma.plan.findMany({ where: { applicationId }, select: { metadata: true } });
  const registered = plans.some((plan) => {
    const r = registrationMode(plan, provider);
    return r.registered && r.mode === mode;
  });
  if (registered) return true;
  const since = (await secretsSavedAt(applicationId, provider)) ?? new Date(0);
  const [checkout, subscription, payment] = await Promise.all([
    prisma.checkoutSession.findFirst({
      where: { applicationId, provider, paymentMode: mode === 'live' ? 'LIVE' : 'TEST', createdAt: { gte: since } },
      select: { id: true },
    }),
    prisma.subscription.findFirst({
      where: { applicationId, provider, providerSubId: { not: null }, createdAt: { gte: since } },
      select: { id: true },
    }),
    prisma.payment.findFirst({
      where: { applicationId, subscription: { provider }, createdAt: { gte: since } },
      select: { id: true },
    }),
  ]);
  if (checkout || subscription || payment) return true;
  return (await latestVerifiedWebhook(applicationId, provider, mode)).receivedAt !== null;
}

function registrationMode(
  plan: Pick<Plan, 'metadata'>,
  provider: BillingProviderName,
): { registered: boolean; mode: BillingMode | null } {
  const meta = (plan.metadata ?? {}) as Record<string, unknown>;
  const entry = meta[provider];
  if (entry === null || typeof entry !== 'object') return { registered: false, mode: null };
  const record = entry as Record<string, unknown>;
  const registered = typeof record.priceId === 'string' || typeof record.planId === 'string';
  const mode = record.mode === 'live' || record.mode === 'test' ? record.mode : null;
  return { registered, mode };
}

/** Check 4: every plan in scope is buyable through this provider, registered in this mode. */
export async function plansCheck(
  applicationId: string,
  provider: BillingProviderName,
  mode: BillingMode,
  plans: readonly ReadinessPlan[],
): Promise<Check> {
  if (plans.length === 0) {
    return {
      id: 'plans',
      provider,
      status: 'WARN',
      message: 'There are no plans to sell: this product has no active plan with a price.',
      fix: 'Create a plan with a price in Panel → your product → Products and pricing → Plans, or reactivate one.',
    };
  }
  const readiness = await planCheckoutReadiness(applicationId, plans);
  for (const plan of plans) {
    const blocker = readiness.get(plan.id)?.blockers.find((b) => b.provider === provider || b.provider === null);
    if (blocker) {
      return { id: 'plans', provider, status: 'FAIL', message: `Plan ${plan.slug}: ${blocker.message}`, fix: blocker.fix };
    }
    const registration = registrationMode(plan, provider);
    if (registration.registered && registration.mode === other(mode)) {
      return {
        id: 'plans',
        provider,
        status: 'FAIL',
        message: `Plan ${plan.slug} is registered at ${label(provider)} in ${modeWord(other(mode))}, and these credentials are ${modeWord(mode)}.`,
        fix: `A registered price cannot move between ${label(provider)} accounts. Create a replacement plan while the ${modeWord(mode)} credentials are set, and retire ${plan.slug}.`,
      };
    }
  }
  const legacy = plans.find((plan) => {
    const r = registrationMode(plan, provider);
    return r.registered && r.mode === null;
  });
  if (legacy) {
    return {
      id: 'plans',
      provider,
      status: 'WARN',
      message: `Plan ${legacy.slug} was registered at ${label(provider)} before Rekey recorded which mode a registration used.`,
      fix: `If checkouts for ${legacy.slug} fail at ${label(provider)}, create a replacement plan while the ${modeWord(mode)} credentials are set, and retire ${legacy.slug}.`,
    };
  }
  return pass('plans', provider, `Every plan in scope can be bought through ${label(provider)} in ${modeWord(mode)}.`);
}

/** Check 5 (preflight): the Application has an origin to send buyers back to. */
export function returnOriginsCheck(app: Pick<Application, 'authConfig'>): Check {
  if (registeredOrigins(app).size === 0) {
    return {
      id: 'return_urls',
      provider: null,
      status: 'FAIL',
      message: 'This product has no Product URL or redirect URL, so the checkout page cannot send buyers back.',
      fix: "Set the Product URL (Panel → your product → Settings → Sign-in methods → Product URL) to your app's origin.",
    };
  }
  return pass('return_urls', null, 'The product has a Product URL or redirect URL to send buyers back to.');
}

/** Check 5 (guard): this checkout's own return URLs are on registered origins. */
export function requestReturnUrlsCheck(
  app: Parameters<typeof checkReturnUrls>[0],
  urls: { successUrl: string; cancelUrl: string },
): Check {
  const warning = checkReturnUrls(app, urls)[0];
  if (warning) {
    return { id: 'return_urls', provider: null, status: 'FAIL', message: warning.message, fix: warning.fix };
  }
  return pass('return_urls', null, 'Both return URLs are on registered origins.');
}

/** Check 6: the public browser credential the provider's component needs. */
export function browserCredentialCheck(provider: BillingProviderName, creds: unknown): Check {
  const data = (creds ?? {}) as Record<string, unknown>;
  if (provider === 'razorpay') return razorpayKeyIdCheck(data);
  if (provider === 'paypal' && !(typeof data.clientId === 'string' && data.clientId.length > 0)) {
    return {
      id: 'browser_credential',
      provider,
      status: 'FAIL',
      message: 'The PayPal client ID is missing. It is a public value, sent only to the checkout page for this product\'s sessions.',
      fix: 'Enter the Client ID in Panel → your product → Settings → Billing setup → Providers → PayPal → Edit.',
    };
  }
  if (provider === 'stripe') {
    const stripe = stripePublishableKeyFailure(data);
    if (stripe !== null) return { id: 'browser_credential', provider, status: 'FAIL', ...stripe };
    return pass('browser_credential', provider, 'Stripe has the publishable key its payment form needs.');
  }
  return pass('browser_credential', provider, `${label(provider)} has the public credential its buttons need.`);
}

/** Check 7: the buyer sees the operator's name and logo. */
export function brandingCheck(app: Pick<Application, 'name' | 'portalBranding'>): Check {
  const branding = (app.portalBranding ?? {}) as Record<string, unknown>;
  const named = typeof branding.displayName === 'string' && branding.displayName.trim() !== '';
  const logo = typeof branding.logoUrl === 'string' && branding.logoUrl.trim() !== '';
  if (!named || !logo) {
    return {
      id: 'branding',
      provider: null,
      status: 'WARN',
      message: `Buyers will see "${named ? String(branding.displayName) : app.name}"${logo ? '' : ' and no logo'}.`,
      fix: 'Set a Display name and Logo URL in Panel → your product → Settings → Portal → Branding.',
    };
  }
  return pass('branding', null, 'The checkout page shows your display name and logo.');
}

/** Check 8: the portal receives CSP violation reports. */
export function cspReportsCheck(probe: ProbeResult | null): Check {
  if (probe === null || probe.status === 'FAIL' || !probe.cspReports) {
    return {
      id: 'csp_reports',
      provider: null,
      status: 'WARN',
      message: "The checkout page's CSP reports are not being received, so a blocked processor script would go unnoticed.",
      fix: 'Check that the portal service is running a version with the checkout page and can reach the API.',
    };
  }
  return pass('csp_reports', null, 'The portal receives CSP reports from the checkout page.');
}

/** How the panel names a product's environment. */
function environmentWord(environment: Application['environment']): string {
  return environment === 'PRODUCTION' ? 'live' : environment.toLowerCase();
}

function notApplicable(mode: BillingMode): Check[] {
  const elsewhere = mode === 'live' ? 'live' : 'development or staging';
  return [
    {
      id: 'provider',
      provider: null,
      status: 'N/A',
      message: `This product has no ${modeWord(mode)} keys.`,
      fix: `Add ${modeWord(mode)} keys for a provider in Panel → your product → Settings → Billing setup → Providers, or use your ${elsewhere} product.`,
    },
  ];
}

async function paidPlans(applicationId: string): Promise<PlanWithDefaultPrice[]> {
  return withDefaultPrices(
    await prisma.plan.findMany({
      where: { applicationId, active: true, defaultPriceId: { not: null } },
      orderBy: { slug: 'asc' },
      include: WITH_DEFAULT_PRICE,
    }),
  );
}

function kindsOf(plans: readonly ReadinessPlan[]): Set<Kind> {
  return new Set(plans.map((p) => (isOneTimePlan(p) ? 'one_time' : 'recurring')));
}

/**
 * Run all eight checks for both modes, probing the portal afresh, and store
 * the result on the Application.
 *
 * @example
 * const { test, live } = await runCheckoutReadiness(app);
 */
export async function runCheckoutReadiness(app: Application): Promise<CheckoutReadiness> {
  const probe = env.CHECKOUT_EMBEDDED_ENABLED ? await probePortal(app.slug, apiUrl()) : null;
  const providers = await billingCredentialsService.listCheckoutEnabled(app.id);
  const plans = await paidPlans(app.id);
  const kinds = kindsOf(plans);

  const columns: Record<BillingMode, Check[]> = { test: [], live: [] };
  for (const mode of ['test', 'live'] as const) {
    const inMode = providers.filter((p) => p.mode === mode);
    if (inMode.length === 0) {
      columns[mode] = notApplicable(mode);
      continue;
    }
    const checks: Check[] = [portalCheck(probe)];
    for (const { provider, currencies } of inMode) {
      const creds = await billingCredentialsService.loadDecrypted(app.id, provider).catch(() => null);
      const lookup = await lookUpWebhook(app, provider, creds);
      // Any answer from the provider means it accepted these credentials.
      const answered = lookup !== null && lookup.state !== 'unreachable';
      const support = providerCheck(provider, mode, kinds, app.environment, true, answered || (await providerProven(app.id, provider, mode)));
      checks.push(support.status !== 'FAIL' && currencies.length === 0 ? noCurrencyCheck(provider) : support);
      checks.push(await webhookCheck(app.id, provider, mode, creds, kinds, lookup));
      checks.push(await plansCheck(app.id, provider, mode, plans));
      checks.push(browserCredentialCheck(provider, creds));
    }
    checks.push(returnOriginsCheck(app), brandingCheck(app), cspReportsCheck(probe));
    columns[mode] = checks;
  }

  const ranAt = new Date();
  const result: CheckoutReadiness = { test: columns.test, live: columns.live, ranAt: ranAt.toISOString() };
  await prisma.application.update({
    where: { id: app.id },
    data: { checkoutReadiness: { ...result, ...(probe !== null && { probe }) } as never, checkoutReadinessAt: ranAt },
  });
  return result;
}

const refreshing = new Set<string>();

/** Re-probe in the background when the stored result is older than five minutes. */
function refreshProbeIfStale(app: Pick<Application, 'id' | 'slug' | 'checkoutReadiness'>): void {
  const probe = storedProbe(app);
  const age = probe ? Date.now() - new Date(probe.at).getTime() : Infinity;
  if (age < PROBE_REFRESH_MS || refreshing.has(app.id)) return;
  refreshing.add(app.id);
  void probePortal(app.slug, apiUrl())
    .then(async (fresh) => {
      const current = await prisma.application.findUnique({ where: { id: app.id }, select: { checkoutReadiness: true } });
      const stored = (current?.checkoutReadiness ?? {}) as Record<string, unknown>;
      await prisma.application.update({ where: { id: app.id }, data: { checkoutReadiness: { ...stored, probe: fresh } as never } });
    })
    .catch(() => undefined)
    .finally(() => refreshing.delete(app.id));
}

/**
 * The per-checkout guard: the first critical check that fails for this one
 * checkout, or null when the Rekey page can serve it.
 *
 * Checks 1 to 6 only; branding and CSP reports never block a checkout.
 *
 * @example
 * const failed = await guardEmbeddedCheckout({ application, provider: 'paypal', mode: 'live', plan, successUrl, cancelUrl });
 * if (failed) fallBackOrRefuse(failed);
 */
export async function guardEmbeddedCheckout(args: {
  application: Application;
  provider: BillingProviderName;
  mode: BillingMode;
  plan: PricedPlan;
  successUrl: string;
  cancelUrl: string;
}): Promise<Check | null> {
  const { application: app, provider, mode, plan } = args;
  const portal = portalCheck(storedProbe(app));
  if (portal.status === 'FAIL') return portal;
  refreshProbeIfStale(app);

  const kinds = new Set<Kind>([isOneTimePlan(plan) ? 'one_time' : 'recurring']);
  const support = providerCheck(provider, mode, kinds, app.environment, false);
  if (support.status === 'FAIL') return support;

  const creds = await billingCredentialsService.loadDecrypted(app.id, provider).catch(() => null);
  const credential = browserCredentialCheck(provider, creds);
  if (credential.status === 'FAIL') return credential;

  const webhook = webhookStoredCheck(provider, creds);
  if (webhook.status === 'FAIL') return webhook;

  // Judged at the price this checkout charges, so its currency stands in for the default's.
  const judged = { ...plan, defaultPrice: plan.planPriceId === null ? null : { currency: plan.currency } };
  const plans = await plansCheck(app.id, provider, mode, [judged]);
  if (plans.status === 'FAIL') return plans;

  const urls = requestReturnUrlsCheck(app, { successUrl: args.successUrl, cancelUrl: args.cancelUrl });
  if (urls.status === 'FAIL') return urls;

  return null;
}

/** Test seam. */
export function __resetForTests(): void {
  refreshing.clear();
}
