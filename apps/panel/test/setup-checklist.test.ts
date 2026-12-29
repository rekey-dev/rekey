/**
 * The Home setup checklist ticks only from what the product's state says,
 * per template, and leaves out a step it cannot read rather than calling it
 * not done.
 */

import { describe, expect, it } from 'vitest';
import type { ApiKeyRow, BillingCredentialRow, PlanRow } from '@/lib/api';
import { PRODUCT_TEMPLATES, productTemplate } from '@/lib/product-templates';
import { setupChecklist, setupFacts, type SetupFacts } from '@/lib/setup-checklist';

const NOTHING: SetupFacts = {
  providerConnected: false,
  priceSet: false,
  portalBranded: false,
  apiKeyActive: false,
  hasCustomer: false,
  hasSucceededPayment: false,
  hasLicenseActivation: false,
  hasRelease: false,
  emailReady: false,
  webhookAdded: false,
};
const EVERYTHING: SetupFacts = Object.fromEntries(Object.keys(NOTHING).map((k) => [k, true])) as unknown as SetupFacts;

const steps = (template: string | null, facts: SetupFacts) =>
  setupChecklist('app_1', template, facts).map((s) => [s.key, s.done] as const);

describe('setup checklist', () => {
  it.each([
    ['desktop', ['price', 'activation', 'release', 'email', 'payment-provider', 'portal', 'test-purchase']],
    ['mobile', ['api-key', 'customer', 'email', 'portal']],
    ['web', ['api-key', 'customer', 'price', 'webhook', 'email', 'payment-provider', 'test-purchase']],
    ['blank', ['api-key', 'customer', 'email']],
  ])('gives a %s product its own steps, none done on a new product', (template, keys) => {
    expect(steps(template, NOTHING)).toEqual(keys.map((k) => [k, false]));
  });

  it('keeps every template at seven steps or fewer, each ticking when its fact holds', () => {
    for (const t of PRODUCT_TEMPLATES) {
      expect(t.steps.length).toBeLessThanOrEqual(7);
      expect(steps(t.key, EVERYTHING).every(([, done]) => done)).toBe(true);
    }
  });

  it('ticks each desktop step from its own fact only', () => {
    const facts: Record<string, keyof SetupFacts> = {
      'payment-provider': 'providerConnected',
      price: 'priceSet',
      release: 'hasRelease',
      activation: 'hasLicenseActivation',
      email: 'emailReady',
      portal: 'portalBranded',
      'test-purchase': 'hasSucceededPayment',
    };
    for (const [key, fact] of Object.entries(facts)) {
      const ticked = steps('desktop', { ...NOTHING, [fact]: true }).filter(([, done]) => done);
      expect(ticked).toEqual([[key, true]]);
    }
  });

  it('treats a product made before templates as blank', () => {
    expect(steps(null, NOTHING)).toEqual(steps('blank', NOTHING));
    expect(productTemplate('something-new').key).toBe('blank');
  });

  it('leaves out a step whose state could not be read', () => {
    expect(steps('blank', { ...NOTHING, apiKeyActive: null })).toEqual([
      ['customer', false],
      ['email', false],
    ]);
  });

  it('links each step straight to the screen that does it', () => {
    const hrefs = setupChecklist('app_1', 'desktop', NOTHING).map((s) => s.href);
    expect(hrefs).toEqual([
      '/applications/app_1/plans',
      '/applications/app_1/licenses',
      '/applications/app_1/releases',
      '/applications/app_1/email',
      '/applications/app_1/billing/providers',
      '/applications/app_1/portal',
      '/applications/app_1/portal',
    ]);
  });
});

describe('setup facts', () => {
  const plan = (over: Partial<PlanRow>): PlanRow =>
    ({ active: true, isFree: false, price: { amount: 900, currency: 'USD' }, ...over }) as unknown as PlanRow;
  const base = {
    app: { billingConfig: { enabled: true }, hostedPortalEnabled: true, portalBranding: {} } as never,
    canReadBilling: true,
    canReadPortal: true,
    keys: [] as ApiKeyRow[],
    providers: [] as BillingCredentialRow[],
    plans: [] as PlanRow[],
    progress: { hasCustomer: false, hasSucceededPayment: false, hasLicenseActivation: false, hasRelease: false },
  };

  it('counts a price only on an active plan that charges something', () => {
    expect(setupFacts({ ...base, plans: [plan({ isFree: true, price: null })] }).priceSet).toBe(false);
    expect(setupFacts({ ...base, plans: [plan({ active: false })] }).priceSet).toBe(false);
    expect(setupFacts({ ...base, plans: [plan({})] }).priceSet).toBe(true);
  });

  it('counts a provider only when one is switched on, and none while payments are off', () => {
    const on = [{ enabled: true }] as BillingCredentialRow[];
    expect(setupFacts({ ...base, providers: [{ enabled: false }] as BillingCredentialRow[] }).providerConnected).toBe(false);
    expect(setupFacts({ ...base, providers: on }).providerConnected).toBe(true);
    const off = { ...base, app: { ...base.app, billingConfig: { enabled: false } } as never, providers: on };
    expect(setupFacts(off).providerConnected).toBe(false);
  });

  it('counts the customer page as branded only when it is on and has something of the owner on it', () => {
    const branded = { displayName: 'Acme', logoUrl: '' };
    expect(setupFacts({ ...base, app: { ...base.app, portalBranding: { displayName: '  ' } } as never }).portalBranded).toBe(false);
    expect(setupFacts({ ...base, app: { ...base.app, portalBranding: branded } as never }).portalBranded).toBe(true);
    expect(
      setupFacts({ ...base, app: { ...base.app, hostedPortalEnabled: false, portalBranding: branded } as never }).portalBranded,
    ).toBe(false);
  });

  it('ignores revoked keys', () => {
    expect(setupFacts({ ...base, keys: [{ revokedAt: '2026-12-01T00:00:00Z' }] as ApiKeyRow[] }).apiKeyActive).toBe(false);
  });

  it('says unknown, not false, for what the caller may not read', () => {
    const facts = setupFacts({ ...base, canReadBilling: false, canReadPortal: false, keys: null, progress: null });
    expect(Object.values(facts).every((v) => v === null)).toBe(true);
  });
});
