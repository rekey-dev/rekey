/**
 * The per-Application sections, grouped the way AppNav shows them. AppNav and
 * the command palette both read this list, so a section added here appears in
 * both places.
 */

import { hasScope, type Scope } from '@/lib/operator-scopes';

export interface AppSection {
  /** Path under `/applications/{id}`, one or more segments. Empty string = the Application landing. */
  seg: string;
  label: string;
  /** Extra words the command palette matches on. */
  keywords?: string;
  /** Active only on this exact path, not on the paths below it. */
  exact?: boolean;
  /** In the command palette but not in AppNav's row, unless you are standing on it. */
  navHidden?: boolean;
  /** AppNav draws a divider before this tab. */
  divideBefore?: boolean;
  /** Starts a labelled run in a group's side navigation, and a divider in its tab row. */
  heading?: string;
}

export interface AppSectionGroup {
  key: string;
  label: string;
  sections: AppSection[];
  /** The tab marked active on a path in this group that no section matches. */
  fallbackSeg?: string;
  /** On wide screens the sections list down the side of the page, under their headings, not in a tab row. */
  sideNav?: boolean;
}

/**
 * Which scope a section needs to be worth showing. Mirrors the API's route
 * declarations (`config.access` on each route), a section whose reads would
 * all 403 is not offered. `null` = always shown: the landing page and
 * Settings, which floor themselves.
 *
 * This is presentation, not enforcement (see Sidebar.tsx). The API refuses
 * on its own; this stops the panel showing somebody a door that will slam.
 */
export const SEG_SCOPE: Record<string, Scope | null> = {
  '': null,
  users: 'overview:read',
  'end-users': 'end-users:read',
  support: 'end-users:read',
  // Gated by workspace role instead, see WORKSPACE_ADMIN_SEGS.
  'support-team': null,
  'support-portal': null,
  onboarding: 'end-users:read',
  roles: 'organizations:read',
  organizations: 'organizations:read',
  activity: 'activity:read',
  lists: 'audience:read',
  auth: 'auth-config:read',
  oauth: 'auth-config:read',
  'oauth-clients': 'auth-config:read',
  mcp: 'auth-config:read',
  revenue: 'billing:read',
  billing: 'billing:read',
  plans: 'billing:read',
  payments: 'billing:read',
  subscriptions: 'billing:read',
  dunning: 'billing:read',
  'unapplied-payments': 'billing:read',
  'billing-log': 'billing:read',
  imports: 'billing:read',
  coupons: 'billing:read',
  referrals: 'billing:read',
  licenses: 'billing:read',
  releases: 'billing:read',
  'release-setup': 'billing:read',
  usage: 'billing:read',
  // The API declares the portal routes under auth-config (they write the
  // Application's portal settings), not billing, so a billing-only grant
  // could open this page but never save it.
  portal: 'auth-config:read',
  'api-keys': 'developer:read',
  webhooks: 'developer:read',
  'app-data': 'developer:read',
  'lemon-squeezy-import': 'billing:read',
  requests: 'activity:read',
  access: 'auth-config:read',
  settings: null,
  lifecycle: null,
  email: 'developer:read',
  'email/templates': 'developer:read',
  'email/custom': 'developer:read',
  'email/logs': 'developer:read',
  'email/suppressions': 'developer:read',
};

/**
 * Sections for workspace owners and admins only, whatever the caller's grant
 * on the Application. Support team and Support portal are two: every read they
 * are built from (the members' grants, the invitations, the security events,
 * the portal settings) and every write they make is OWNER/ADMIN in the API,
 * so a member holding full access on the app would open them to a refusal.
 */
export const WORKSPACE_ADMIN_SEGS: readonly string[] = ['support-team', 'support-portal'];

/**
 * Whether the caller is offered a section, from their access to the
 * Application (`ApplicationRow.access`). Presentation only; the API decides.
 *
 * @example
 * sectionOffered('support-team', { level: 'APP_ADMIN', scopes: null }); // false
 */
export function sectionOffered(seg: string, access: { level: string | null; scopes: string[] | null }): boolean {
  if (WORKSPACE_ADMIN_SEGS.includes(seg)) return access.level === 'workspace-admin';
  const need = SEG_SCOPE[seg];
  return need === null || need === undefined || hasScope(access.scopes, need);
}

/**
 * Billing children the API gates behind `requireBillingEnabled`. While billing
 * is off they stay in the group (so their paths resolve and get a sub-row) but
 * are not offered unless you are standing on one. Setup is the one billing page
 * that is never gated: it is where billing is turned on.
 */
export const BILLING_GATED_SEGS: readonly string[] = [
  'revenue',
  'plans',
  'payments',
  'subscriptions',
  'dunning',
  'unapplied-payments',
  'billing-log',
  'imports',
  'coupons',
  'referrals',
  'licenses',
  'releases',
  'release-setup',
  'usage',
  'portal',
];

/**
 * The eight navigation items, grouped by the job an operator came to do.
 * Settings holds every page that configures the product; the other seven hold
 * the people, money and traffic that pass through it. The
 * interface says Product, Customer and Team account where the API and the
 * routes still say application, end-user and organization. Each section's
 * keywords carry the older nav words too, so the command palette finds both.
 */
export const APP_SECTION_GROUPS: AppSectionGroup[] = [
  {
    key: 'home',
    label: 'Home',
    sections: [
      { seg: '', label: 'Overview', keywords: 'dashboard stats home application product' },
      { seg: 'activity', label: 'Activity', keywords: 'security events sign-ins' },
    ],
  },
  {
    key: 'customers',
    label: 'Customers',
    sections: [
      { seg: 'end-users', label: 'Customers', keywords: 'users end-users end users accounts sign-in devices' },
      { seg: 'users', label: 'Insights', keywords: 'users analytics active users dau mau retention funnel' },
      { seg: 'organizations', label: 'Team accounts', keywords: 'users organizations organisations orgs teams' },
      { seg: 'support', label: 'Support mode', keywords: 'users support cases capabilities diagnostics debug' },
      { seg: 'support-team', label: 'Support team', keywords: 'users support agents senior helpdesk cx activity permissions levels' },
    ],
  },
  {
    key: 'products',
    label: 'Products and pricing',
    sections: [
      { seg: 'plans', label: 'Plans', keywords: 'billing pricing price prices cost subscription entitlements what is included' },
      { seg: 'coupons', label: 'Coupons', keywords: 'billing discounts promo' },
      { seg: 'referrals', label: 'Referrals', keywords: 'billing affiliates partners commission payouts referral links codes' },
    ],
  },
  {
    key: 'licences',
    label: 'Licences and devices',
    sections: [
      { seg: 'licenses', label: 'Licences', keywords: 'billing licenses license keys seats activations computers machines free seat free up seat release seat release device' },
      { seg: 'releases', label: 'Releases', keywords: 'updates installers downloads versions update feed electron' },
    ],
  },
  {
    key: 'payments',
    label: 'Payments',
    sections: [
      { seg: 'payments', label: 'Payments', keywords: 'billing charges refunds invoices' },
      { seg: 'subscriptions', label: 'Subscriptions', keywords: 'billing renewals renewing trials cancelling churn past due subscribers' },
      { seg: 'revenue', label: 'Revenue', keywords: 'billing overview mrr chart' },
      { seg: 'unapplied-payments', label: 'Unapplied', keywords: 'billing unmatched payments' },
      { seg: 'dunning', label: 'Failed-payment recovery', keywords: 'billing dunning failed payments retries' },
      {
        seg: 'billing-log',
        label: 'Billing log',
        keywords: 'billing history trail events fallback default price reconciliation refunds why',
      },
    ],
  },
  {
    key: 'emails',
    label: 'Emails',
    // The per-event editor at `email/{eventKey}` matches no tab, so it marks Templates.
    fallbackSeg: 'email/templates',
    sections: [
      { seg: 'email/templates', label: 'Templates', keywords: 'email event emails copy' },
      { seg: 'email/custom', label: 'Custom templates', keywords: 'email send by key' },
      { seg: 'email/logs', label: 'Delivery', keywords: 'email sent bounced log' },
      { seg: 'email/suppressions', label: 'Suppressions', keywords: 'email bounces complaints unsubscribed' },
      { seg: 'lists', label: 'Lists', keywords: 'audience waitlist newsletter contact form subscribers', divideBefore: true },
    ],
  },
  {
    // What a developer wires up first comes first; storage and metering next;
    // the two ways other software signs customers in after that.
    key: 'developers',
    label: 'Developers',
    sections: [
      { seg: 'api-keys', label: 'API keys', keywords: 'developer secret keys publishable' },
      { seg: 'webhooks', label: 'Webhooks', keywords: 'developer endpoints deliveries events' },
      { seg: 'requests', label: 'Requests', keywords: 'developer request logs' },
      { seg: 'app-data', label: 'App data', keywords: 'collections documents json schema storage database', divideBefore: true },
      { seg: 'usage', label: 'Meters', keywords: 'billing usage meters credits metered' },
      // Inbound: apps that sign customers in USING this product. The outbound
      // direction is Settings, Sign-in providers. Naming both "OAuth" made an
      // operator paste a client id into the provider form.
      {
        seg: 'oauth-clients',
        label: 'OAuth clients',
        keywords: 'authentication oidc identity provider inbound',
        divideBefore: true,
      },
      { seg: 'mcp', label: 'MCP', keywords: 'authentication model context protocol agents end-users customers' },
      // A one-off migration, linked from Billing setup. It stays in the group
      // so its path still resolves to an item.
      { seg: 'imports', label: 'Imports', keywords: 'billing migrate subscriptions import', navHidden: true },
      {
        seg: 'lemon-squeezy-import',
        label: 'Lemon Squeezy import',
        keywords: 'migrate licence license keys import lemonsqueezy',
        divideBefore: true,
      },
    ],
  },
  {
    // Everything that configures the product itself, as opposed to the people
    // and money that pass through it.
    key: 'settings',
    label: 'Settings',
    sideNav: true,
    sections: [
      {
        seg: 'settings',
        label: 'General',
        keywords: 'lifecycle disable enable promote production sign out all end-users customers sessions kill switch timezone environment',
      },
      {
        seg: 'auth',
        label: 'Sign-in methods',
        keywords: 'developers authentication methods password sign-in mfa magic link passkeys devices device binding website',
        heading: 'Sign-in and access',
      },
      { seg: 'oauth', label: 'Sign-in providers', keywords: 'developers authentication oauth google microsoft github social redirect uri desktop' },
      // Both role catalogs on one page: splitting them put the word "roles" on
      // two pages meaning different things, with no place to see the difference.
      { seg: 'roles', label: 'Roles', keywords: 'developers users permissions organization roles team account' },
      { seg: 'access', label: 'Allowed origins & IPs', keywords: 'developer access ip allowlist cors origins network' },
      {
        seg: 'onboarding',
        label: 'Onboarding',
        keywords: 'users profile fields questions schema skip complete',
        heading: 'Customer experience',
      },
      { seg: 'portal', label: 'Portal', keywords: 'billing customer billing portal branding logo colours' },
      {
        seg: 'support-portal',
        label: 'Support portal',
        keywords: 'support portal cx helpdesk agents address switch on off two-factor mfa reason title',
      },
      { seg: 'email', label: 'Email sending', keywords: 'emails email settings smtp resend sender transport', exact: true },
      {
        seg: 'release-setup',
        label: 'Downloads and updates',
        heading: 'Releases',
        keywords: 'releases setup update feed electron tauri rust android storage bucket s3 signing key minisign manifest download access',
      },
      {
        seg: 'billing',
        label: 'Billing setup',
        keywords: 'billing setup providers stripe paypal razorpay tebex dodo credentials',
        heading: 'Payments',
      },
    ],
  },
];

const BILLING_SETUP_SEG = 'billing';

const BILLING_ONLY_GROUP_KEYS = new Set(
  APP_SECTION_GROUPS.filter((g) => g.sections.every((s) => BILLING_GATED_SEGS.includes(s.seg))).map((g) => g.key),
);

export interface ResolvedAppNav {
  /** The items offered to this caller, in order. */
  items: Array<{ key: string; label: string; seg: string; active: boolean; off: boolean }>;
  activeGroup: AppSectionGroup;
  /** The active item's sections, as offered to this caller. */
  tabs: AppSection[];
  activeSeg: string;
}

/**
 * Which item and section a path under `/applications/{id}` sits in, and what
 * this caller is offered around it.
 *
 * While billing is off, billing-gated sections stay in their item so their
 * paths still resolve to it, and are only left out of `tabs`. An item left
 * with nothing offered points at Billing setup, the one place billing is
 * turned on, and is marked `off`. A section the caller cannot read is not
 * offered, and neither is an item with none left unless it is all billing or
 * holds the current page.
 *
 * @example
 * resolveAppNav('email/logs', { billingEnabled: true, access: { level: null, scopes: null } }).activeSeg; // 'email/logs'
 */
export function resolveAppNav(
  currentPath: string,
  opts: { billingEnabled: boolean; access: { level: string | null; scopes: string[] | null } },
): ResolvedAppNav {
  const currentSeg = currentPath.split('/')[0] ?? '';
  const inGroup = (c: AppSection): boolean => (c.seg.split('/')[0] ?? '') === currentSeg;
  const matches = (c: AppSection): boolean =>
    c.seg === currentPath || (!c.exact && c.seg !== '' && currentPath.startsWith(`${c.seg}/`));
  const hidden = new Set<string>(opts.billingEnabled ? [] : BILLING_GATED_SEGS);
  const offered = (c: AppSection): boolean => !c.navHidden && !hidden.has(c.seg);

  const scoped = APP_SECTION_GROUPS.map((g) => ({
    ...g,
    sections: g.sections.filter((c) => sectionOffered(c.seg, opts.access)),
  })).filter(
    (g) =>
      g.sections.length > 0 &&
      (g.sections.some(offered) || BILLING_ONLY_GROUP_KEYS.has(g.key) || g.sections.some(inGroup)),
  );
  // The full list is the fallback so a URL the caller typed still resolves.
  // A section match wins over a shared first segment: `email` is a Settings
  // page while `email/templates` belongs to Emails.
  const holding = (test: (c: AppSection) => boolean): AppSectionGroup | undefined =>
    scoped.find((g) => g.sections.some(test)) ?? APP_SECTION_GROUPS.find((g) => g.sections.some(test));
  const activeGroup = holding(matches) ?? holding(inGroup) ?? scoped[0] ?? APP_SECTION_GROUPS[0]!;
  const activeSeg =
    activeGroup.sections.filter(matches).sort((a, b) => b.seg.length - a.seg.length)[0]?.seg ??
    activeGroup.fallbackSeg ??
    currentSeg;

  return {
    items: scoped.map((g) => ({
      key: g.key,
      label: g.label,
      seg: g.sections.find(offered)?.seg ?? BILLING_SETUP_SEG,
      active: g.key === activeGroup.key,
      off: !g.sections.some(offered),
    })),
    activeGroup,
    // A hidden section stays in the row while you are standing on it.
    tabs: activeGroup.sections.filter((c) => offered(c) || c.seg === activeSeg),
    activeSeg,
  };
}
