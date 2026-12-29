import type { OnboardingStep } from '@/components/OnboardingChecklist';
import type { ApiKeyRow, ApplicationRow, BillingCredentialRow, PlanRow } from '@/lib/api';
import { productTemplate } from '@/lib/product-templates';

/**
 * What the product's state says is done. `null` means the panel could not
 * read it (no scope, or the read failed): that step is left out rather than
 * shown as not done.
 */
export interface SetupFacts {
  providerConnected: boolean | null;
  priceSet: boolean | null;
  portalBranded: boolean | null;
  apiKeyActive: boolean | null;
  hasCustomer: boolean | null;
  hasSucceededPayment: boolean | null;
  hasLicenseActivation: boolean | null;
  hasRelease: boolean | null;
  emailReady: boolean | null;
  webhookAdded: boolean | null;
}

/** GET /tenant/applications/:id/setup-progress. */
export interface SetupProgress {
  hasCustomer: boolean;
  hasSucceededPayment: boolean;
  hasLicenseActivation: boolean;
  hasRelease: boolean;
}

export type SetupStepKey =
  | 'payment-provider'
  | 'price'
  | 'release'
  | 'activation'
  | 'portal'
  | 'test-purchase'
  | 'api-key'
  | 'customer'
  | 'email'
  | 'webhook';

interface StepDef {
  label: string;
  description: string;
  /** Section under `/applications/:id`. */
  seg: string;
  fact: keyof SetupFacts;
}

const STEPS: Record<SetupStepKey, StepDef> = {
  'payment-provider': {
    label: 'Connect a payment provider',
    description: 'Link the service that takes card payments, such as Stripe or PayPal, so customers can pay you.',
    seg: 'billing/providers',
    fact: 'providerConnected',
  },
  price: {
    label: 'Set a price',
    description:
      'Create what customers buy, what is included and what it costs. You can give a customer the plan by hand to try it, before any payment provider is connected.',
    seg: 'plans',
    fact: 'priceSet',
  },
  release: {
    label: 'Add your first release',
    description: 'Say where your installer is stored so customers with a licence get the download and updates.',
    seg: 'releases',
    fact: 'hasRelease',
  },
  activation: {
    label: 'Activate a licence from your app',
    description: 'Issue yourself a licence here, then have your app check the key, to prove the two are connected.',
    seg: 'licenses',
    fact: 'hasLicenseActivation',
  },
  portal: {
    label: 'Brand your customer page',
    description: 'Turn on the page where customers sign in and manage their account, and add your name or logo.',
    seg: 'portal',
    fact: 'portalBranded',
  },
  'test-purchase': {
    label: 'Make a test purchase',
    description: 'Buy from your customer page with a test card, to check payment and access work end to end.',
    seg: 'portal',
    fact: 'hasSucceededPayment',
  },
  'api-key': {
    label: 'Create an API key',
    description: "Your app's server uses it to talk to Rekey.",
    seg: 'api-keys',
    fact: 'apiKeyActive',
  },
  email: {
    label: 'Set up email sending',
    description: 'So customers get their sign-in links, password resets and receipts. Until then you pass links on by hand.',
    seg: 'email',
    fact: 'emailReady',
  },
  webhook: {
    label: 'Hear about changes',
    description: 'Add a webhook so your app is told when a customer subscribes, cancels or a payment fails.',
    seg: 'webhooks',
    fact: 'webhookAdded',
  },
  customer: {
    label: 'Sign up your first customer',
    description: 'Create an account from your app, or add one by hand, to see sign-in working.',
    seg: 'end-users',
    fact: 'hasCustomer',
  },
};

/**
 * The checklist for one product: its template's steps, each ticked from
 * `facts`. Steps whose fact is unknown are left out.
 *
 * @example
 * setupChecklist('app_1', 'blank', facts).map((s) => s.done); // [true, false]
 */
export function setupChecklist(
  applicationId: string,
  template: string | null | undefined,
  facts: SetupFacts,
): OnboardingStep[] {
  return productTemplate(template).steps.flatMap((key) => {
    const step = STEPS[key];
    const done = facts[step.fact];
    if (done === null) return [];
    return [{ key, label: step.label, description: step.description, href: `/applications/${applicationId}/${step.seg}`, done }];
  });
}

/**
 * The facts the panel already has on the product's Home, plus the
 * `setup-progress` read. Each read is `null` when it was not made or failed.
 */
export function setupFacts(input: {
  app: Pick<ApplicationRow, 'billingConfig' | 'hostedPortalEnabled' | 'portalBranding'>;
  canReadBilling: boolean;
  canReadPortal: boolean;
  keys: ApiKeyRow[] | null;
  providers: BillingCredentialRow[] | null;
  plans: PlanRow[] | null;
  progress: SetupProgress | null;
  /** Whether some way to send email is set up; null when unread. */
  emailReady?: boolean | null;
  /** Whether a webhook endpoint is switched on; null when unread. */
  webhookAdded?: boolean | null;
}): SetupFacts {
  const { app, keys, providers, plans, progress } = input;
  const billingOn = app.billingConfig.enabled;
  // With payments off nothing is connected or priced, whatever a read would say.
  const billingFact = (read: () => boolean | null): boolean | null =>
    !input.canReadBilling ? null : !billingOn ? false : read();
  return {
    providerConnected: billingFact(() => (providers === null ? null : providers.some((p) => p.enabled))),
    priceSet: billingFact(() =>
      plans === null ? null : plans.some((p) => p.active && !p.isFree && p.price !== null),
    ),
    portalBranded: input.canReadPortal
      ? Boolean(app.hostedPortalEnabled) &&
        Object.values(app.portalBranding ?? {}).some((v) => typeof v === 'string' && v.trim() !== '')
      : null,
    apiKeyActive: keys === null ? null : keys.some((k) => !k.revokedAt),
    hasCustomer: progress?.hasCustomer ?? null,
    hasSucceededPayment: progress?.hasSucceededPayment ?? null,
    hasLicenseActivation: progress?.hasLicenseActivation ?? null,
    hasRelease: progress?.hasRelease ?? null,
    emailReady: input.emailReady ?? null,
    webhookAdded: input.webhookAdded ?? null,
  };
}
