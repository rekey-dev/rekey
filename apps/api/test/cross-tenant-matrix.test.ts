/**
 * Cross-tenant isolation matrix for `/api/v1/tenant/applications/:id/*`.
 *
 * Tenancy on this surface is NOT enforced by a global preHandler. Every route
 * makes its own `ensureAppAccess(req, id, need)` call (see
 * `src/lib/app-access.ts`). That is 80-odd hand-written call sites, and a
 * single forgotten one is a silent cross-tenant read of another operator's
 * Stripe credentials, SMTP password, or end-user list. Nothing but a test
 * catches it.
 *
 * So: build two workspaces, then for every sub-resource of A's Application ask
 * B's OWNER for it and require the non-disclosing 404. 404 rather than 403 is
 * deliberate, `notFound()` in app-access.ts returns `APPLICATION_NOT_FOUND`
 * precisely so the endpoint is not an existence oracle. Asserting 403 here
 * would be asserting a regression.
 *
 * Two things make this able to fail rather than pass vacuously:
 *
 *   1. **A positive control per probe.** Fastify answers an unrouted URL with
 *      404 too (`ROUTE_NOT_FOUND`), so a typo in the matrix would produce a
 *      green "cross-tenant denied" for a route that does not exist. Each case
 *      therefore first asserts the OWNING workspace is *not* refused.
 *   2. **A completeness guard** driven off the live route table
 *      (`app.swagger()`), not off this file. Adding an `:id` sub-resource
 *      without a matrix entry fails the suite.
 *
 * Adding a route later: add one PROBES entry. That is the whole job.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const BASE = '/api/v1/tenant/applications';

// `light-my-request` is a transitive dependency of fastify, not one apps/api
// declares, so its types are not resolvable here. Derive the response type
// from `inject` itself instead of adding a dependency for one annotation.
type InjectResponse = Awaited<Promise<LightMyRequestResponse>>;

interface Probe {
  /**
   * First path segment after `:id`, '' for the Application resource itself.
   * Matched against the live route table by the completeness guard below.
   */
  subResource: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Appended to `/api/v1/tenant/applications/<appId>`. */
  suffix: string;
  payload?: Record<string, unknown>;
}

/**
 * One probe per sub-resource. A read is preferred where the sub-resource has
 * one (cheapest, and a leaked read is the damaging direction); write-only
 * sub-resources use their mutating verb. The probe only has to reach
 * `ensureAppAccess`, what the handler does afterwards is other tests' job.
 */
const PROBES: Probe[] = [
  { subResource: '', method: 'GET', suffix: '' },
  { subResource: 'access', method: 'GET', suffix: '/access' },
  { subResource: 'api-keys', method: 'GET', suffix: '/api-keys' },
  // Clients registered against the Application as their authorization server.
  // The DELETE matters more than the GET here: a client id is a public value,
  // so revoke-by-id must be scoped by applicationId or anyone who has seen one
  // can remove it from someone else's Application.
  { subResource: 'oauth-clients', method: 'GET', suffix: '/oauth-clients' },
  {
    subResource: 'oauth-clients',
    method: 'DELETE',
    suffix: '/oauth-clients/some-client-id',
  },
  // Lifecycle. All three mutate an Application in ways another workspace must
  // never reach: `promote` spends a production slot out of the OWNER's quota,
  // and `disable` takes a live product offline. A missing scope check here
  // would let anyone holding an application id switch off someone else's
  // product, which is the highest-impact write in the whole table.
  // A subscription id is a cuid an operator of another workspace could hold, and
  // this route rewrites what that subscription GRANTS, the commercial terms of
  // someone else's customer. The scope lives in the service's query; this proves
  // it.
  {
    subResource: 'subscriptions',
    method: 'PATCH',
    suffix: '/subscriptions/some-subscription-id/entitlement-overrides',
    payload: { 'FEATURE:x': 1 },
  },
  { subResource: 'promote', method: 'POST', suffix: '/promote' },
  { subResource: 'disable', method: 'POST', suffix: '/disable', payload: {} },
  { subResource: 'disable', method: 'DELETE', suffix: '/disable' },
  { subResource: 'auth-config', method: 'PATCH', suffix: '/auth-config', payload: {} },
  { subResource: 'billing-config', method: 'PATCH', suffix: '/billing-config', payload: {} },
  // The encrypted Stripe/PayPal/Razorpay keys. Worst possible omission.
  { subResource: 'billing-credentials', method: 'GET', suffix: '/billing-credentials' },
  {
    subResource: 'billing-credentials',
    method: 'GET',
    suffix: '/billing-credentials/webhook-events',
  },
  {
    subResource: 'billing-credentials',
    method: 'DELETE',
    suffix: '/billing-credentials/stripe',
  },
  { subResource: 'billing', method: 'GET', suffix: '/billing/providers' },
  // The checkout page setting decides where another operator's buyers pay,
  // and readiness probes their portal: both must refuse a stranger.
  { subResource: 'checkout', method: 'GET', suffix: '/checkout' },
  { subResource: 'checkout', method: 'GET', suffix: '/checkout/readiness' },
  { subResource: 'checkout', method: 'GET', suffix: '/checkout/status' },
  {
    subResource: 'checkout',
    method: 'PATCH',
    suffix: '/checkout',
    payload: { paymentMode: 'test', checkoutMode: 'REDIRECT' },
  },
  { subResource: 'billing', method: 'GET', suffix: '/billing/stats' },
  { subResource: 'coupons', method: 'GET', suffix: '/coupons' },
  { subResource: 'dunning', method: 'GET', suffix: '/dunning' },
  { subResource: 'email-config', method: 'GET', suffix: '/email-config' },
  // The SMTP password.
  { subResource: 'email-credentials', method: 'DELETE', suffix: '/email-credentials' },
  {
    subResource: 'email-sender',
    method: 'PATCH',
    suffix: '/email-sender',
    payload: { fromName: 'Probe' },
  },
  { subResource: 'email-logs', method: 'GET', suffix: '/email-logs' },
  { subResource: 'email-templates', method: 'GET', suffix: '/email-templates' },
  // Custom templates: the send settings, and the templates themselves. The
  // test-send writes to a provider on the owner's behalf, the publish makes a
  // template sendable, and the delete stops a backend's mail.
  { subResource: 'custom-email-settings', method: 'GET', suffix: '/custom-email-settings' },
  {
    subResource: 'custom-email-settings',
    method: 'PATCH',
    suffix: '/custom-email-settings',
    payload: { recipientsMustBeEndUsers: true },
  },
  { subResource: 'custom-email-templates', method: 'GET', suffix: '/custom-email-templates' },
  { subResource: 'custom-email-templates', method: 'GET', suffix: '/custom-email-templates/some_key' },
  {
    subResource: 'custom-email-templates',
    method: 'POST',
    suffix: '/custom-email-templates/some_key/publish',
  },
  {
    subResource: 'custom-email-templates',
    method: 'POST',
    suffix: '/custom-email-templates/some_key/test-send',
  },
  { subResource: 'custom-email-templates', method: 'DELETE', suffix: '/custom-email-templates/some_key' },
  { subResource: 'application-roles', method: 'GET', suffix: '/application-roles' },
  // Support mode: the open cases name another workspace's customers and carry
  // the operators' reasons; the catalogue is application configuration.
  { subResource: 'support-cases', method: 'GET', suffix: '/support-cases' },
  { subResource: 'support-capabilities', method: 'GET', suffix: '/support-capabilities' },
  // A note is written onto another workspace's customer's case.
  { subResource: 'end-users', method: 'POST', suffix: '/end-users/some-user/support/notes', payload: { body: 'probe' } },
  { subResource: 'end-users', method: 'GET', suffix: '/end-users' },
  // Profile fields: the schema is application configuration, and the per-user
  // routes write another workspace's customer's answers.
  { subResource: 'profile-schema', method: 'GET', suffix: '/profile-schema' },
  { subResource: 'profile-schema', method: 'PUT', suffix: '/profile-schema', payload: { fields: [] } },
  { subResource: 'end-users', method: 'PATCH', suffix: '/end-users/some-user/profile', payload: {} },
  { subResource: 'end-users', method: 'POST', suffix: '/end-users/some-user/email', payload: { email: 'probe@example.com', reason: 'probe' } },
  { subResource: 'end-users', method: 'POST', suffix: '/end-users/some-user/onboarding/complete' },
  { subResource: 'end-users', method: 'POST', suffix: '/end-users/some-user/onboarding/skip' },
  { subResource: 'end-users', method: 'GET', suffix: '/end-users/some-user/insights' },
  { subResource: 'end-users', method: 'GET', suffix: '/end-users/some-user/license-activations' },
  // The email-control and subscription-import surfaces. Both read and write
  // per-Application configuration, and the import one reads a book of business:
  // exactly the shape that must answer 404 to a stranger rather than
  // confirming the Application exists.
  { subResource: 'email-send-control', method: 'GET', suffix: '/email-send-control' },
  {
    subResource: 'email-send-control',
    method: 'PATCH',
    suffix: '/email-send-control',
    payload: { emailsEnabled: false },
  },
  {
    subResource: 'email-send-control',
    method: 'PATCH',
    suffix: '/email-send-control/welcome',
    payload: { enabled: false },
  },
  { subResource: 'email-stats', method: 'GET', suffix: '/email-stats' },
  { subResource: 'email-suppressions', method: 'GET', suffix: '/email-suppressions' },
  {
    subResource: 'email-suppressions',
    method: 'POST',
    suffix: '/email-suppressions',
    payload: { address: 'stranger@example.com', reason: 'manual' },
  },
  {
    subResource: 'email-suppressions',
    method: 'DELETE',
    suffix: '/email-suppressions/stranger@example.com',
  },
  { subResource: 'subscription-imports', method: 'GET', suffix: '/subscription-imports' },
  { subResource: 'lemon-squeezy-imports', method: 'GET', suffix: '/lemon-squeezy-imports' },
  {
    subResource: 'subscription-imports',
    method: 'POST',
    suffix: '/subscription-imports',
    payload: { provider: 'external', matchStrategy: 'email' },
  },
  // Lists hold the addresses of people who never signed up. The list id is a
  // cuid, so each id-taking route is probed with one that does not exist: the
  // workspace check must refuse before anything looks the list up.
  { subResource: 'referrals', method: 'GET', suffix: '/referrals/programs' },
  { subResource: 'referrals', method: 'POST', suffix: '/referrals/programs', payload: { key: 'probe', name: 'Probe', commissionKind: 'PERCENT', basisPoints: 1000, appliesTo: 'FIRST_PAYMENT' } },
  { subResource: 'referrals', method: 'GET', suffix: '/referrals/partners' },
  { subResource: 'referrals', method: 'GET', suffix: '/referrals/partners/probe-partner' },
  { subResource: 'referrals', method: 'GET', suffix: '/referrals/partners/probe-partner/ledger' },
  { subResource: 'referrals', method: 'GET', suffix: '/referrals/attributions' },
  { subResource: 'referrals', method: 'GET', suffix: '/referrals/payable' },
  { subResource: 'referrals', method: 'POST', suffix: '/referrals/partners/probe-partner/payouts', payload: { amount: 100, currency: 'USD', method: 'bank' } },
  { subResource: 'referrals', method: 'POST', suffix: '/referrals/payouts/probe-payout/void' },
  { subResource: 'referrals', method: 'POST', suffix: '/referrals/attributions/probe-attribution/review', payload: { status: 'ACTIVE' } },
  { subResource: 'lists', method: 'GET', suffix: '/lists' },
  { subResource: 'lists', method: 'POST', suffix: '/lists', payload: { key: 'probe_list', name: 'Probe' } },
  { subResource: 'lists', method: 'GET', suffix: '/lists/probe-list' },
  { subResource: 'lists', method: 'PATCH', suffix: '/lists/probe-list', payload: { name: 'Probe' } },
  { subResource: 'lists', method: 'POST', suffix: '/lists/probe-list/archive' },
  { subResource: 'lists', method: 'DELETE', suffix: '/lists/probe-list/archive' },
  { subResource: 'lists', method: 'GET', suffix: '/lists/probe-list/members' },
  { subResource: 'lists', method: 'GET', suffix: '/lists/probe-list/submissions' },
  { subResource: 'lists', method: 'POST', suffix: '/lists/probe-list/members/probe-member/unsubscribe' },
  { subResource: 'lists', method: 'GET', suffix: '/lists/probe-list/export.csv' },
  // Erasure cannot be undone, so another workspace reaching it would destroy
  // data it cannot see.
  { subResource: 'contacts', method: 'DELETE', suffix: '/contacts/probe-contact' },
  { subResource: 'app-data', method: 'GET', suffix: '/app-data' },
  { subResource: 'app-data', method: 'PUT', suffix: '/app-data', payload: { enabled: true } },
  {
    subResource: 'app-data',
    method: 'POST',
    suffix: '/app-data/collections',
    payload: { key: 'probe_notes', ownerScope: 'user', accessPreset: 'private', jsonSchema: { type: 'object' } },
  },
  { subResource: 'app-data', method: 'GET', suffix: '/app-data/collections/probe_notes' },
  { subResource: 'app-data', method: 'PATCH', suffix: '/app-data/collections/probe_notes', payload: { description: 'Probe' } },
  { subResource: 'app-data', method: 'DELETE', suffix: '/app-data/collections/probe_notes' },
  { subResource: 'licenses', method: 'GET', suffix: '/licenses' },
  { subResource: 'license-trials', method: 'GET', suffix: '/license-trials' },
  // Listing a server here lets tokens be issued for it under another workspace's product.
  { subResource: 'mcp-resources', method: 'GET', suffix: '/mcp-resources' },
  { subResource: 'mcp-resources', method: 'PUT', suffix: '/mcp-resources', payload: { resources: [] } },
  { subResource: 'releases', method: 'GET', suffix: '/releases' },
  { subResource: 'releases', method: 'DELETE', suffix: '/releases/probe-release' },
  // Download access decides whether another workspace's installers are public.
  { subResource: 'release-settings', method: 'GET', suffix: '/release-settings' },
  // Storage use and the public manifest addresses of another workspace's product.
  { subResource: 'release-overview', method: 'GET', suffix: '/release-overview' },
  // Lowering another workspace's limit would stop its uploads.
  { subResource: 'release-storage', method: 'POST', suffix: '/release-storage/check-uploads', payload: {} },
  { subResource: 'release-storage-limit', method: 'PUT', suffix: '/release-storage-limit', payload: { maxBytes: null } },
  // An upload address writes into the storage another workspace pays for.
  {
    subResource: 'release-uploads',
    method: 'POST',
    suffix: '/release-uploads',
    payload: {
      fileName: 'Probe-1.0.0.exe',
      size: 1,
      sha512: `${'A'.repeat(86)}==`,
      version: '1.0.0',
      platform: 'windows',
      arch: 'x64',
    },
  },
  // Publishing a version ships another workspace's build to its customers.
  { subResource: 'release-versions', method: 'PATCH', suffix: '/release-versions/1.0.0', payload: { status: 'PUBLISHED' } },
  // Writing storage credentials points another workspace's downloads at a bucket of the caller's choosing.
  {
    subResource: 'release-storage',
    method: 'PUT',
    suffix: '/release-storage',
    payload: { host: 'probe.example.com', region: 'auto', accessKeyId: 'probe', secretAccessKey: 'probe' },
  },
  // Setting another workspace's signing key would let the caller sign builds that pass its check, or stop its publishing.
  {
    subResource: 'release-signing-key',
    method: 'PUT',
    suffix: '/release-signing-key',
    payload: { format: 'MINISIGN', publicKey: 'RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3' },
  },
  { subResource: 'release-signing-key', method: 'DELETE', suffix: '/release-signing-key' },
  { subResource: 'oauth-config', method: 'DELETE', suffix: '/oauth-config/google' },
  { subResource: 'organization-roles', method: 'GET', suffix: '/organization-roles' },
  { subResource: 'organizations', method: 'GET', suffix: '/organizations' },
  { subResource: 'payments', method: 'GET', suffix: '/payments' },
  { subResource: 'subscriptions', method: 'GET', suffix: '/subscriptions' },
  { subResource: 'plans', method: 'GET', suffix: '/plans' },
  { subResource: 'plans', method: 'GET', suffix: '/plans/probe-plan/entitlements' },
  { subResource: 'portal', method: 'PATCH', suffix: '/portal', payload: {} },
  { subResource: 'requests', method: 'GET', suffix: '/requests' },
  { subResource: 'rotate-public-key', method: 'POST', suffix: '/rotate-public-key', payload: {} },
  { subResource: 'rotate-sessions', method: 'POST', suffix: '/rotate-sessions', payload: {} },
  { subResource: 'stats', method: 'GET', suffix: '/stats' },
  { subResource: 'setup-progress', method: 'GET', suffix: '/setup-progress' },
  { subResource: 'support-portal', method: 'GET', suffix: '/support-portal' },
  { subResource: 'settings', method: 'PATCH', suffix: '/settings', payload: { reportingTimezone: 'Europe/Berlin' } },
  { subResource: 'analytics', method: 'GET', suffix: '/analytics/users' },
  // Value leaves the building through all three POSTs, so each is probed and
  // not just the list. A cross-tenant refund would pay a stranger's buyer back
  // out of this operator's balance; a cross-tenant extend would hand a
  // stranger's customer free access. The case id is a non-existent one on
  // purpose, the tenant check has to refuse before anything looks it up, so a
  // 404 for "wrong workspace" and a 404 for "no such case" must be
  // indistinguishable from outside.
  { subResource: 'unapplied-payments', method: 'GET', suffix: '/unapplied-payments' },
  {
    subResource: 'unapplied-payments',
    method: 'POST',
    suffix: '/unapplied-payments/probe-case/refund',
    payload: {},
  },
  {
    subResource: 'unapplied-payments',
    method: 'POST',
    suffix: '/unapplied-payments/probe-case/extend',
    payload: { days: 30 },
  },
  {
    subResource: 'unapplied-payments',
    method: 'POST',
    suffix: '/unapplied-payments/probe-case/dismiss',
    payload: { note: 'probe' },
  },
  { subResource: 'usage-meters', method: 'GET', suffix: '/usage-meters' },
  { subResource: 'webhooks', method: 'GET', suffix: '/webhooks' },
];

interface Workspace {
  accessToken: string;
  tenantId: string;
}

function errorCode(res: InjectResponse): string | undefined {
  return (res.json() as { error?: { code?: string } }).error?.code;
}

describe('cross-tenant isolation matrix', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  // Fixtures are built inside each `it()`, not in a shared beforeAll: setup.ts
  // TRUNCATEs every domain table before each test, so shared state would be
  // gone by the time the case runs.
  async function workspace(tag: string): Promise<Workspace> {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: {
        email: `xt-${tag}-${Math.random().toString(36).slice(2, 10)}@example.com`,
        password: 'pw-one-two-three',
        workspaceName: `XT ${tag}`,
      },
    });
    expect(r.statusCode).toBe(201);
    const data = r.json().data as { accessToken: string; activeTenantId: string };
    return { accessToken: data.accessToken, tenantId: data.activeTenantId };
  }

  async function createApplication(owner: Workspace): Promise<string> {
    const r = await app.inject({
      method: 'POST',
      url: `${BASE}/`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { name: 'XT app', slug: `xt-app-${Math.random().toString(36).slice(2, 10)}` },
    });
    expect(r.statusCode).toBe(201);
    return (r.json().data as { id: string }).id;
  }

  function send(
    probe: Probe,
    applicationId: string,
    accessToken: string,
  ): Promise<InjectResponse> {
    const opts: InjectOptions = {
      method: probe.method,
      url: `${BASE}/${applicationId}${probe.suffix}`,
      headers: { authorization: `Bearer ${accessToken}` },
    };
    if (probe.payload !== undefined) opts.payload = probe.payload;
    return app.inject(opts);
  }

  it.each(PROBES.map((probe) => [`${probe.method} :id${probe.suffix}`, probe] as const))(
    '%s — another workspace gets 404 APPLICATION_NOT_FOUND, never the resource',
    async (_label, probe) => {
      const a = await workspace('a');
      const b = await workspace('b');
      const applicationId = await createApplication(a);

      // Positive control. Without it a typo'd suffix would still "pass" the
      // assertion below, because an unrouted URL is also a 404.
      const owner = await send(probe, applicationId, a.accessToken);
      expect(errorCode(owner)).not.toBe('ROUTE_NOT_FOUND');
      expect(errorCode(owner)).not.toBe('APPLICATION_NOT_FOUND');

      // The guard itself. B's operator is OWNER of B and a stranger to A.
      const stranger = await send(probe, applicationId, b.accessToken);
      expect(stranger.statusCode).toBe(404);
      expect(errorCode(stranger)).toBe('APPLICATION_NOT_FOUND');
    },
  );

  it('every :id sub-resource in the live route table has a probe', () => {
    // The route table, not a source grep, this is what the server actually
    // serves. A new sub-resource lands here the moment it is registered.
    const doc = (app as unknown as { swagger: () => { paths: Record<string, unknown> } }).swagger();
    const registered = new Set<string>();
    for (const path of Object.keys(doc.paths)) {
      const rest = path.startsWith(`${BASE}/{id}`) ? path.slice(`${BASE}/{id}`.length) : null;
      if (rest === null) continue;
      // '' for the Application itself, otherwise the first segment after {id}.
      registered.add(rest === '' ? '' : (rest.split('/')[1] ?? ''));
    }

    const probed = new Set(PROBES.map((p) => p.subResource));
    const unprobed = [...registered].filter((s) => !probed.has(s)).sort();
    expect(
      unprobed,
      'a tenant-scoped Application sub-resource has no cross-tenant probe — add one to PROBES',
    ).toEqual([]);

    // And the reverse: a probe naming a sub-resource that no longer exists is
    // dead weight that would keep passing forever.
    const stale = [...probed].filter((s) => !registered.has(s)).sort();
    expect(stale, 'PROBES names a sub-resource the server no longer serves').toEqual([]);
  });
});
