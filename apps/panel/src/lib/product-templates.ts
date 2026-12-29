import type { ProductTemplate } from '@rekey.dev/shared-types';
import type { SetupStepKey } from '@/lib/setup-checklist';
import type { IconName } from '@/components/Icon';

export interface ProductTemplateDef {
  key: ProductTemplate;
  title: string;
  /** What the template turns on, in a few words. */
  summary: string;
  icon: IconName;
  /** Sent as `enableBilling` on create. Turning payments on charges nothing and can be undone in Billing setup. */
  enableBilling: boolean;
  /** The setup checklist on the product's Home, in order. At most six. */
  steps: SetupStepKey[];
}

const BLANK: ProductTemplateDef = {
  key: 'blank',
  title: 'Blank',
  summary: 'Sign-in only',
  icon: 'plus',
  enableBilling: false,
  steps: ['api-key', 'customer', 'email'],
};

/**
 * What an owner picks when creating a product. A template only chooses
 * starting settings the create call already accepts and which checklist Home
 * shows. It never creates plans or prices and never hides a section.
 */
export const PRODUCT_TEMPLATES: readonly ProductTemplateDef[] = [
  {
    key: 'desktop',
    title: 'Desktop app',
    summary: 'Payments and licence keys',
    icon: 'monitor',
    enableBilling: true,
    // The order someone builds in: something to sell, the app checking a key, then taking money.
    steps: ['price', 'activation', 'release', 'email', 'payment-provider', 'portal', 'test-purchase'],
  },
  {
    key: 'mobile',
    title: 'Mobile app',
    summary: 'Sign-in, app store billing',
    icon: 'smartphone',
    enableBilling: false,
    steps: ['api-key', 'customer', 'email', 'portal'],
  },
  {
    key: 'web',
    title: 'Web app',
    summary: 'Payments and subscriptions',
    icon: 'globe',
    enableBilling: true,
    // Sign-in first, then a plan and hearing about changes, and money last: none of the
    // earlier steps needs a payment provider.
    steps: ['api-key', 'customer', 'price', 'webhook', 'email', 'payment-provider', 'test-purchase'],
  },
  BLANK,
];

/**
 * The template for a product, `blank` for one created before templates or
 * with a value this panel does not know.
 *
 * @example
 * productTemplate('desktop').enableBilling; // true
 */
export function productTemplate(key: string | null | undefined): ProductTemplateDef {
  return PRODUCT_TEMPLATES.find((t) => t.key === key) ?? BLANK;
}
