/**
 * Where each operator route is offered besides the HTTP API: as an MCP tool,
 * and in the panel. `test/operator-surface-coverage.test.ts` reads the live
 * route table against this file, so a new route under an operator prefix fails
 * the build until it is given a tool or a reason here, and is reachable from
 * the panel or has a reason here.
 *
 * Keys are `METHOD url` as Fastify registers them.
 */

/** The routes each operator MCP tool does the work of. A tool calls the service, not the route. */
export const TOOL_ROUTES: Readonly<Record<string, readonly string[]>> = {
  add_organization_member: [
    'POST /api/v1/tenant/applications/:id/organizations/:orgId/members',
  ],
  archive_contact_list: [
    'POST /api/v1/tenant/applications/:id/lists/:listId/archive',
  ],
  block_device: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/devices/:deviceId/block',
  ],
  cancel_subscription: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/subscriptions/:subId/cancel',
  ],
  change_member_role: [
    'PATCH /api/v1/tenant/workspace/members/:id',
  ],
  close_support_case: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/support/end',
  ],
  complete_onboarding: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/onboarding/complete',
  ],
  configure_billing_provider: [
    'PUT /api/v1/tenant/applications/:id/billing-credentials/:provider',
  ],
  create_application: [
    'POST /api/v1/tenant/applications',
  ],
  create_contact_list: [
    'POST /api/v1/tenant/applications/:id/lists',
  ],
  create_coupon: [
    'POST /api/v1/tenant/applications/:id/coupons',
  ],
  create_organization_role: [
    'POST /api/v1/tenant/applications/:id/organization-roles',
  ],
  create_plan: [
    'POST /api/v1/tenant/applications/:id/plans',
  ],
  create_refund: [
    'POST /api/v1/tenant/applications/:id/payments/:paymentId/refunds',
  ],
  create_release: [
    'POST /api/v1/tenant/applications/:id/releases',
  ],
  create_usage_meter: [
    'POST /api/v1/tenant/applications/:id/usage-meters',
  ],
  create_webhook_endpoint: [
    'POST /api/v1/tenant/applications/:id/webhooks',
  ],
  delete_organization_role: [
    'DELETE /api/v1/tenant/applications/:id/organization-roles/:name',
  ],
  get_billing_reconciliation: [
    'GET /api/v1/tenant/applications/:id/billing/reconciliation',
  ],
  get_billing_stats: [
    'GET /api/v1/tenant/applications/:id/billing/stats',
  ],
  get_contact_list_stats: [
    'GET /api/v1/tenant/applications/:id/lists/:listId',
  ],
  get_dunning_status: [
    'GET /api/v1/tenant/applications/:id/dunning',
  ],
  get_end_user: [
    'GET /api/v1/tenant/applications/:id/end-users/:euid',
    'GET /api/v1/tenant/applications/:id/end-users/:euid/billing',
  ],
  get_end_user_credits: [
    'GET /api/v1/tenant/applications/:id/end-users/:euid/credits',
  ],
  get_organization: [
    'GET /api/v1/tenant/applications/:id/organizations/:orgId',
  ],
  get_payment: [
    'GET /api/v1/tenant/applications/:id/payments/:paymentId',
  ],
  get_profile_schema: [
    'GET /api/v1/tenant/applications/:id/profile-schema',
  ],
  get_release: [
    'GET /api/v1/tenant/applications/:id/releases/:releaseId',
  ],
  get_release_overview: [
    'GET /api/v1/tenant/applications/:id/release-overview',
    'GET /api/v1/tenant/applications/release-overviews',
  ],
  get_reporting_currency: [
    'GET /api/v1/tenant/applications/:id/billing/reporting-currency',
  ],
  get_user_analytics: [
    'GET /api/v1/tenant/applications/:id/analytics/users',
  ],
  get_workspace_overview: [
    'GET /api/v1/tenant/workspace',
  ],
  invite_member: [
    'POST /api/v1/tenant/workspace/invitations',
  ],
  list_api_keys: [
    'GET /api/v1/tenant/applications/:id/api-keys',
  ],
  list_applications: [
    'GET /api/v1/tenant/applications',
    'GET /api/v1/tenant/applications/:id',
  ],
  list_contact_lists: [
    'GET /api/v1/tenant/applications/:id/lists',
  ],
  list_coupons: [
    'GET /api/v1/tenant/applications/:id/coupons',
    'GET /api/v1/tenant/applications/:id/coupons/:code',
  ],
  list_devices: [
    'GET /api/v1/tenant/applications/:id/end-users/:euid/devices',
  ],
  list_email_logs: [
    'GET /api/v1/tenant/applications/:id/email-logs',
  ],
  list_end_user_sessions: [
    'GET /api/v1/tenant/applications/:id/end-users/:euid/sessions',
  ],
  list_end_users: [
    'GET /api/v1/tenant/applications/:id/end-users',
  ],
  list_invitations: [
    'GET /api/v1/tenant/workspace/invitations',
  ],
  list_license_activations: [
    'GET /api/v1/tenant/applications/:id/licenses/:licenseId/activations',
  ],
  list_licenses: [
    'GET /api/v1/tenant/applications/:id/licenses',
  ],
  list_list_members: [
    'GET /api/v1/tenant/applications/:id/lists/:listId/members',
  ],
  list_list_submissions: [
    'GET /api/v1/tenant/applications/:id/lists/:listId/submissions',
  ],
  list_member_grants: [
    'GET /api/v1/tenant/workspace/members/:id/grants',
  ],
  list_members: [
    'GET /api/v1/tenant/workspace/members',
  ],
  list_organization_roles: [
    'GET /api/v1/tenant/applications/:id/organization-roles',
  ],
  list_organizations: [
    'GET /api/v1/tenant/applications/:id/organizations',
  ],
  list_payment_refunds: [
    'GET /api/v1/tenant/applications/:id/payments/:paymentId/refunds',
  ],
  list_plan_entitlements: [
    'GET /api/v1/tenant/applications/:id/plans/:slug/entitlements',
  ],
  list_plans: [
    'GET /api/v1/tenant/applications/:id/plans',
  ],
  list_price_fallbacks: [
    'GET /api/v1/tenant/applications/:id/billing/price-fallbacks',
  ],
  list_releases: [
    'GET /api/v1/tenant/applications/:id/releases',
  ],
  list_subscription_imports: [
    'GET /api/v1/tenant/applications/:id/subscription-imports',
    'GET /api/v1/tenant/applications/:id/subscription-imports/:runId',
  ],
  list_support_cases: [
    'GET /api/v1/tenant/applications/:id/support-cases',
  ],
  list_unapplied_payments: [
    'GET /api/v1/tenant/applications/:id/unapplied-payments',
  ],
  list_usage_meters: [
    'GET /api/v1/tenant/applications/:id/usage-meters',
  ],
  list_webhook_deliveries: [
    'GET /api/v1/tenant/applications/:id/webhooks/:endpointId/deliveries',
  ],
  list_webhook_endpoints: [
    'GET /api/v1/tenant/applications/:id/webhooks',
  ],
  mint_api_key: [
    'POST /api/v1/tenant/applications/:id/api-keys',
  ],
  preview_checkout_routing: [
    'POST /api/v1/tenant/applications/:id/billing/checkout/preview',
  ],
  publish_release: [
    'PATCH /api/v1/tenant/applications/:id/releases/:releaseId',
  ],
  put_plan_entitlement: [
    'PUT /api/v1/tenant/applications/:id/plans/:slug/entitlements',
  ],
  recent_billing_events: [
    'GET /api/v1/tenant/applications/:id/billing/events',
    'GET /api/v1/tenant/applications/:id/billing/payments/:entityId/events',
    'GET /api/v1/tenant/applications/:id/billing/subscriptions/:entityId/events',
    'GET /api/v1/tenant/applications/:id/end-users/:entityId/billing-events',
  ],
  recent_payments: [
    'GET /api/v1/tenant/applications/:id/payments',
  ],
  recent_subscriptions: [
    'GET /api/v1/tenant/applications/:id/subscriptions',
  ],
  recent_security_events: [
    'GET /api/v1/tenant/security-events',
  ],
  recent_webhook_events: [
    'GET /api/v1/tenant/applications/:id/billing-credentials/webhook-events',
  ],
  register_plan_with_provider: [
    'POST /api/v1/tenant/applications/:id/plans/:slug/register',
  ],
  release_device: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/devices/:deviceId/release',
  ],
  release_license_activation: [
    'POST /api/v1/tenant/applications/:id/licenses/:licenseId/activations/:activationId/release',
  ],
  remove_member: [
    'DELETE /api/v1/tenant/workspace/members/:id',
  ],
  remove_plan_price: [
    'DELETE /api/v1/tenant/applications/:id/plans/:planId/prices/:currency',
  ],
  restore_contact_list: [
    'DELETE /api/v1/tenant/applications/:id/lists/:listId/archive',
  ],
  retry_webhook_delivery: [
    'POST /api/v1/tenant/applications/:id/webhooks/:endpointId/deliveries/:deliveryId/retry',
  ],
  send_test_webhook_event: [
    'POST /api/v1/tenant/applications/:id/webhooks/:endpointId/test',
  ],
  revoke_api_key: [
    'DELETE /api/v1/tenant/applications/:id/api-keys/:keyId',
  ],
  revoke_end_user_sessions: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/sessions/revoke-all',
  ],
  revoke_invitation: [
    'DELETE /api/v1/tenant/workspace/invitations/:id',
  ],
  set_organization_member_role: [
    'PATCH /api/v1/tenant/applications/:id/organizations/:orgId/members/:euid',
  ],
  set_plan_active: [
    'PATCH /api/v1/tenant/applications/:id/plans/:slug',
  ],
  set_plan_price: [
    'PUT /api/v1/tenant/applications/:id/plans/:planId/prices/:currency',
  ],
  set_profile_schema: [
    'PUT /api/v1/tenant/applications/:id/profile-schema',
  ],
  set_release_rollout: [
    'PATCH /api/v1/tenant/applications/:id/releases/:releaseId',
  ],
  set_reporting_currency: [
    'PUT /api/v1/tenant/applications/:id/billing/reporting-currency',
  ],
  skip_onboarding: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/onboarding/skip',
  ],
  unblock_device: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/devices/:deviceId/unblock',
  ],
  unlock_end_user: [
    'POST /api/v1/tenant/applications/:id/end-users/:euid/unlock',
  ],
  unsubscribe_list_member: [
    'POST /api/v1/tenant/applications/:id/lists/:listId/members/:memberId/unsubscribe',
  ],
  update_auth_config: [
    'PATCH /api/v1/tenant/applications/:id/auth-config',
  ],
  update_contact_list: [
    'PATCH /api/v1/tenant/applications/:id/lists/:listId',
  ],
  update_coupon: [
    'PATCH /api/v1/tenant/applications/:id/coupons/:code',
  ],
  update_end_user_profile: [
    'PATCH /api/v1/tenant/applications/:id/end-users/:euid/profile',
  ],
  update_organization_role: [
    'PATCH /api/v1/tenant/applications/:id/organization-roles/:name',
  ],
  update_plan: [
    'PATCH /api/v1/tenant/applications/:id/plans/:slug',
  ],
  update_webhook_endpoint: [
    'PATCH /api/v1/tenant/applications/:id/webhooks/:endpointId',
  ],
  withdraw_release: [
    'PATCH /api/v1/tenant/applications/:id/releases/:releaseId',
  ],
};

/**
 * Routes that a tool of the stdio package (`@rekey.dev/mcp`) calls and no
 * hosted operator tool stands for yet.
 */
export const PACKAGE_TOOL_ROUTES: Readonly<Record<string, readonly string[]>> = {
  get_referral_partner_ledger: ['GET /api/v1/tenant/applications/:id/referrals/partners/:partnerId/ledger'],
  get_referral_payable: ['GET /api/v1/tenant/applications/:id/referrals/payable'],
  list_referral_partners: ['GET /api/v1/tenant/applications/:id/referrals/partners'],
  list_referral_programs: ['GET /api/v1/tenant/applications/:id/referrals/programs'],
};

/** Tools that match no single route, and why they exist anyway. */
export const TOOLS_WITHOUT_A_ROUTE: Readonly<Record<string, string>> = {
  application_health:
    'A workspace-wide rollup across products, built for an agent. The panel reads each product through its own routes.',
  get_workspace_overview:
    'A workspace-wide rollup across products, built for an agent. The panel reads each product through its own routes.',
  recent_failed_webhook_deliveries:
    'Reads failed deliveries across every endpoint in the workspace. The HTTP API lists them per endpoint.',
};

/**
 * Routes that are deliberately not an MCP tool, grouped by the reason. A
 * reason says who does this instead and why, in a sentence or two.
 */
const WITHOUT_A_TOOL: ReadonlyArray<{ why: string; routes: readonly string[] }> = [
  {
    why:
      'Stores, shows or removes a secret for an outside service. A person sets it up in the panel; configure_billing_provider is the one tool, kept for first-time setup.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/billing-credentials/:provider',
      'DELETE /api/v1/tenant/applications/:id/email-credentials',
      'DELETE /api/v1/tenant/applications/:id/oauth-clients/:clientId',
      'DELETE /api/v1/tenant/applications/:id/oauth-config/:provider',
      'DELETE /api/v1/tenant/applications/:id/release-storage',
      'GET /api/v1/tenant/applications/:id/billing-credentials',
      'GET /api/v1/tenant/applications/:id/oauth-clients',
      'GET /api/v1/tenant/applications/:id/release-storage',
      'PATCH /api/v1/tenant/applications/:id/billing-credentials/:provider',
      'POST /api/v1/tenant/applications/:id/billing-credentials/:provider/register-webhook',
      'POST /api/v1/tenant/applications/:id/webhooks/:endpointId/rotate-secret',
      'PUT /api/v1/tenant/applications/:id/email-credentials',
      'PUT /api/v1/tenant/applications/:id/oauth-config/:provider',
      'PUT /api/v1/tenant/applications/:id/release-storage',
      'PUT /api/v1/tenant/applications/:id/release-storage-limit',
    ],
  },
  {
    why:
      'Email wording and sender details are written and previewed in the panel\'s editor, where the result can be seen before it is saved.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/custom-email-templates/:key',
      'DELETE /api/v1/tenant/applications/:id/email-templates/:eventKey',
      'GET /api/v1/tenant/applications/:id/custom-email-settings',
      'GET /api/v1/tenant/applications/:id/custom-email-templates',
      'GET /api/v1/tenant/applications/:id/custom-email-templates/:key',
      'GET /api/v1/tenant/applications/:id/email-config',
      'GET /api/v1/tenant/applications/:id/email-templates',
      'GET /api/v1/tenant/applications/:id/email-templates/:eventKey',
      'PATCH /api/v1/tenant/applications/:id/custom-email-settings',
      'PATCH /api/v1/tenant/applications/:id/custom-email-templates/:key',
      'PATCH /api/v1/tenant/applications/:id/email-sender',
      'POST /api/v1/tenant/applications/:id/custom-email-templates',
      'POST /api/v1/tenant/applications/:id/custom-email-templates/:key/publish',
      'PUT /api/v1/tenant/applications/:id/email-templates/:eventKey',
    ],
  },
  {
    why:
      'Deletes something that cannot be brought back. An agent can change it or switch it off; a person deletes it in the panel.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/app-data/collections/:key',
      'DELETE /api/v1/tenant/applications/:id/application-roles/:name',
      'DELETE /api/v1/tenant/applications/:id/contacts/:contactId',
      'DELETE /api/v1/tenant/applications/:id/end-users/:euid',
      'DELETE /api/v1/tenant/applications/:id/licenses/:licenseId',
      'POST /api/v1/tenant/applications/:id/licenses/batch/:batchId/revoke',
      'DELETE /api/v1/tenant/applications/:id/organizations/:orgId',
      'DELETE /api/v1/tenant/applications/:id/organizations/:orgId/members/:euid',
      'DELETE /api/v1/tenant/applications/:id/plans/:slug/entitlements/:entId',
      'DELETE /api/v1/tenant/applications/:id/release-versions/:version',
      'DELETE /api/v1/tenant/applications/:id/releases/:releaseId',
      'DELETE /api/v1/tenant/applications/:id/support-capabilities/:name',
      'DELETE /api/v1/tenant/applications/:id/usage-meters/:slug',
      'DELETE /api/v1/tenant/applications/:id/webhooks/:endpointId',
    ],
  },
  {
    why:
      'Partner payouts, adjustments and reviews are money owed to people outside the workspace. A person approves them in the panel; the @rekey.dev/mcp package reads the programme.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/referrals/partners/:partnerId/codes/:codeId',
      'GET /api/v1/tenant/applications/:id/referrals/attributions',
      'GET /api/v1/tenant/applications/:id/referrals/partners/:partnerId',
      'GET /api/v1/tenant/applications/:id/referrals/partners/:partnerId/payouts',
      'PATCH /api/v1/tenant/applications/:id/referrals/partners/:partnerId',
      'PATCH /api/v1/tenant/applications/:id/referrals/programs/:programId',
      'POST /api/v1/tenant/applications/:id/referrals/attributions/:attributionId/review',
      'POST /api/v1/tenant/applications/:id/referrals/partners',
      'POST /api/v1/tenant/applications/:id/referrals/partners/:partnerId/adjustments',
      'POST /api/v1/tenant/applications/:id/referrals/partners/:partnerId/codes',
      'POST /api/v1/tenant/applications/:id/referrals/partners/:partnerId/payouts',
      'POST /api/v1/tenant/applications/:id/referrals/payouts/:payoutId/void',
      'POST /api/v1/tenant/applications/:id/referrals/programs',
    ],
  },
  {
    why:
      'A product setting an owner changes rarely and on purpose, in the panel. update_auth_config covers sign-in settings.',
    routes: [
      'GET /api/v1/tenant/applications/:id/access',
      'GET /api/v1/tenant/applications/:id/checkout',
      'GET /api/v1/tenant/applications/:id/mcp-resources',
      'GET /api/v1/tenant/applications/:id/release-settings',
      'GET /api/v1/tenant/applications/:id/support-portal',
      'PATCH /api/v1/tenant/applications/:id/billing-config',
      'PATCH /api/v1/tenant/applications/:id/checkout',
      'PATCH /api/v1/tenant/applications/:id/portal',
      'PATCH /api/v1/tenant/applications/:id/release-settings',
      'PATCH /api/v1/tenant/applications/:id/settings',
      'POST /api/v1/tenant/applications/:id/portal/domain/verify',
      'PUT /api/v1/tenant/applications/:id/access',
      'PUT /api/v1/tenant/applications/:id/mcp-resources',
      'PUT /api/v1/tenant/applications/:id/support-portal',
    ],
  },
  {
    why:
      'Names that the product\'s own code depends on. They change together with a deploy, through the panel or the HTTP API, not in a conversation.',
    routes: [
      'GET /api/v1/tenant/applications/:id/app-data',
      'GET /api/v1/tenant/applications/:id/app-data/collections/:key',
      'GET /api/v1/tenant/applications/:id/application-roles',
      'GET /api/v1/tenant/applications/:id/support-capabilities',
      'PATCH /api/v1/tenant/applications/:id/app-data/collections/:key',
      'PATCH /api/v1/tenant/applications/:id/application-roles/:name',
      'POST /api/v1/tenant/applications/:id/app-data/collections',
      'POST /api/v1/tenant/applications/:id/application-roles',
      'POST /api/v1/tenant/applications/:id/support-capabilities',
      'PUT /api/v1/tenant/applications/:id/app-data',
    ],
  },
  {
    why:
      'Gives paid access, or moves money, with no provider checkout behind it. A person does it in the panel, where the amount and the reason are reviewed. create_refund covers a recorded payment.',
    routes: [
      'PATCH /api/v1/tenant/applications/:id/subscriptions/:subId/entitlement-overrides',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/credits/grant',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/subscriptions',
      'POST /api/v1/tenant/applications/:id/licenses',
      'PATCH /api/v1/tenant/applications/:id/licenses/:licenseId',
      'POST /api/v1/tenant/applications/:id/licenses/batch',
      'POST /api/v1/tenant/applications/:id/organizations/:orgId/licenses/:licenseId/rotate-key',
      'POST /api/v1/tenant/applications/:id/plans/:planId/issue-missing-licenses',
      'POST /api/v1/tenant/applications/:id/unapplied-payments/:caseId/dismiss',
      'POST /api/v1/tenant/applications/:id/unapplied-payments/:caseId/extend',
      'POST /api/v1/tenant/applications/:id/unapplied-payments/:caseId/refund',
    ],
  },
  {
    why:
      'A one-time move from another billing system, reviewed step by step in the panel before anything is applied.',
    routes: [
      'GET /api/v1/tenant/applications/:id/lemon-squeezy-imports',
      'GET /api/v1/tenant/applications/:id/lemon-squeezy-imports/:runId',
      'POST /api/v1/tenant/applications/:id/lemon-squeezy-imports',
      'POST /api/v1/tenant/applications/:id/lemon-squeezy-imports/:runId/apply',
      'POST /api/v1/tenant/applications/:id/subscription-imports',
      'POST /api/v1/tenant/applications/:id/subscription-imports/:runId/apply',
    ],
  },
  {
    why:
      'Decides which customers get which emails. A person changes it in the panel; list_email_logs shows an agent what was held back and why.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/email-suppressions/:address',
      'GET /api/v1/tenant/applications/:id/email-send-control',
      'GET /api/v1/tenant/applications/:id/email-suppressions',
      'PATCH /api/v1/tenant/applications/:id/email-send-control',
      'PATCH /api/v1/tenant/applications/:id/email-send-control/:eventKey',
      'POST /api/v1/tenant/applications/:id/email-suppressions',
    ],
  },
  {
    why:
      'Who is in the workspace and what each person may touch is changed by an owner in the panel. An agent that could widen access could widen its own.',
    routes: [
      'DELETE /api/v1/tenant/workspace/members/:id/grants/:applicationId',
      'GET /api/v1/tenant/workspace/limits',
      'PATCH /api/v1/tenant/workspace',
      'POST /api/v1/tenant/workspace',
      'PUT /api/v1/tenant/workspace/members/:id/grants',
      'PUT /api/v1/tenant/workspace/members/:id/kind',
    ],
  },
  {
    why:
      'Changes a whole product at once: going live, switching it off, or signing every customer out. Owner-only, in the panel.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/disable',
      'POST /api/v1/tenant/applications/:id/disable',
      'POST /api/v1/tenant/applications/:id/promote',
      'POST /api/v1/tenant/applications/:id/rotate-public-key',
      'POST /api/v1/tenant/applications/:id/rotate-sessions',
    ],
  },
  {
    why:
      'Feeds the panel\'s dashboard and setup checklist. application_health and get_workspace_overview give an agent the same picture.',
    routes: [
      'GET /api/v1/tenant/applications/:id/billing/providers',
      'GET /api/v1/tenant/applications/:id/checkout/readiness',
      'GET /api/v1/tenant/applications/:id/checkout/status',
      'GET /api/v1/tenant/applications/:id/requests',
      'GET /api/v1/tenant/applications/:id/stats',
      'GET /api/v1/tenant/applications/:id/license-trials',
    ],
  },
  {
    why:
      'Feeds one tab of the panel\'s customer page. get_end_user, list_devices and list_license_activations give an agent the same facts.',
    routes: [
      'GET /api/v1/tenant/applications/:id/end-users/:euid/ban',
      'GET /api/v1/tenant/applications/:id/end-users/:euid/insights',
      'GET /api/v1/tenant/applications/:id/end-users/:euid/license-activations',
      'GET /api/v1/tenant/applications/:id/end-users/:euid/support',
    ],
  },
  {
    why:
      'Reads that only shape the panel\'s own forms and checklists.',
    routes: [
      'GET /api/v1/tenant/applications/:id/setup-progress',
      'GET /api/v1/tenant/applications/check-slug',
      'GET /api/v1/tenant/workspace/creation-mode',
      'GET /api/v1/tenant/workspace/subscription-grants-mode',
    ],
  },
  {
    why:
      'Renders or sends a sample email for the template editor in the panel.',
    routes: [
      'POST /api/v1/tenant/applications/:id/custom-email-templates/:key/preview',
      'POST /api/v1/tenant/applications/:id/custom-email-templates/:key/test-send',
      'POST /api/v1/tenant/applications/:id/email-templates/:eventKey/preview',
      'POST /api/v1/tenant/applications/:id/email-templates/:eventKey/test-send',
    ],
  },
  {
    why:
      'Opening or changing a support case means choosing what the customer is allowed and writing why. That stays with a person; list_support_cases and close_support_case are the tools.',
    routes: [
      'PATCH /api/v1/tenant/applications/:id/end-users/:euid/support',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/support',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/support/notes',
    ],
  },
  {
    why:
      'Plumbing for the support portal\'s own sign-in. Nothing for an agent to do.',
    routes: [
      'GET /api/v1/tenant/support-portal/mine',
      'GET /api/v1/tenant/support-portal/resolve',
      'POST /api/v1/tenant/support-portal/handoff',
    ],
  },
  {
    why:
      'Signs in as a customer, or takes a sign-in factor off their account. A person does it in the panel, with a reason.',
    routes: [
      'POST /api/v1/tenant/applications/:id/end-users/:euid/impersonate',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/impersonate/end',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/mfa/remove',
    ],
  },
  {
    why:
      'Moves a customer\'s account to another address, which decides who can reset its password. A person does it in the panel, with a reason.',
    routes: [
      'POST /api/v1/tenant/applications/:id/end-users/:euid/email',
    ],
  },
  {
    why:
      'Team accounts are made and run by their own members. An operator steps in from the panel; add_organization_member and set_organization_member_role cover membership.',
    routes: [
      'GET /api/v1/tenant/applications/:id/organizations/:orgId/billing',
      'PATCH /api/v1/tenant/applications/:id/organizations/:orgId',
      'POST /api/v1/tenant/applications/:id/organizations',
    ],
  },
  {
    why:
      'The key that signs releases. It is made and replaced by a person in the panel.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/release-signing-key',
      'GET /api/v1/tenant/applications/:id/release-signing-key',
      'PUT /api/v1/tenant/applications/:id/release-signing-key',
    ],
  },
  {
    why:
      'Versions are made by the upload flow in the panel or the CLI. The release tools cover what happens after: publish, roll out, withdraw.',
    routes: [
      'GET /api/v1/tenant/applications/:id/release-versions',
      'GET /api/v1/tenant/applications/:id/release-versions/:version',
      'PATCH /api/v1/tenant/applications/:id/release-versions/:version',
    ],
  },
  {
    why:
      'A ban cuts a customer off from the product. A person decides it, in the panel, with a reason.',
    routes: [
      'POST /api/v1/tenant/applications/:id/end-users/:euid/ban',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/unban',
    ],
  },
  {
    why:
      'A bulk export of personal data. It is downloaded by a person and kept out of an agent\'s context.',
    routes: [
      'GET /api/v1/tenant/applications/:id/end-users/:euid/export',
      'GET /api/v1/tenant/applications/:id/lists/:listId/export.csv',
      'GET /api/v1/tenant/applications/:id/end-users/export.csv',
      'GET /api/v1/tenant/applications/:id/payments/export.csv',
      'GET /api/v1/tenant/applications/:id/subscriptions/export.csv',
    ],
  },
  {
    why:
      'Customers make and manage their own accounts. Making or editing one by hand is an exception a person handles in the panel; update_end_user_profile covers profile fields.',
    routes: [
      'PATCH /api/v1/tenant/applications/:id/end-users/:euid',
      'POST /api/v1/tenant/applications/:id/end-users',
    ],
  },
  {
    why:
      'Feeds the panel\'s delivery charts. list_email_logs answers what happened to a given email.',
    routes: [
      'GET /api/v1/tenant/applications/:id/email-stats',
      'GET /api/v1/tenant/workspace/email-logs',
    ],
  },
  {
    why:
      'Puts an email in a customer\'s inbox that they did not ask for. A person sends it, with a reason.',
    routes: [
      'POST /api/v1/tenant/applications/:id/end-users/:euid/send-password-reset',
      'POST /api/v1/tenant/applications/:id/end-users/:euid/send-verification',
    ],
  },
  {
    why:
      'Uploads installer files from the browser. A tool call cannot carry a file.',
    routes: [
      'POST /api/v1/tenant/applications/:id/release-storage/check-uploads',
      'POST /api/v1/tenant/applications/:id/release-uploads',
    ],
  },
  {
    why:
      'A resend makes a new link for the inviter to pass on. invite_member and revoke_invitation cover what an agent does with invitations.',
    routes: [
      'POST /api/v1/tenant/workspace/invitations/:id/resend',
    ],
  },
  {
    why:
      'Changing a meter changes what existing usage costs. A person does it in the panel; create_usage_meter covers setup.',
    routes: [
      'PATCH /api/v1/tenant/applications/:id/usage-meters/:slug',
    ],
  },
  {
    why:
      'release_device frees one device, which is what a support request asks for. Freeing every device at once is a panel action.',
    routes: [
      'POST /api/v1/tenant/applications/:id/end-users/:euid/devices/release-all',
    ],
  },
  {
    why:
      'revoke_end_user_sessions signs the customer out everywhere, which is what a support request asks for. Ending one session is done from the list in the panel.',
    routes: [
      'DELETE /api/v1/tenant/applications/:id/end-users/:euid/sessions/:sessionId',
    ],
  },
];

export const NOT_AN_MCP_TOOL: Readonly<Record<string, string>> = Object.fromEntries(
  WITHOUT_A_TOOL.flatMap((group) => group.routes.map((route) => [route, group.why])),
);

/** Every route named in a group above, with repeats, so the test can refuse one that is listed twice. */
export const ROUTES_WITHOUT_A_TOOL: readonly string[] = WITHOUT_A_TOOL.flatMap((group) => group.routes);

/** Routes that are deliberately not in the panel, and why. */
export const NOT_IN_THE_PANEL: Readonly<Record<string, string>> = {
  'GET /api/v1/tenant/applications/:id/checkout/readiness':
    'The panel reads checkout/status, which carries the last readiness run, and switching a payment mode runs it again. This route is for a script that wants a fresh run on its own.',
  'POST /api/v1/tenant/applications/:id/end-users/:euid/onboarding/complete':
    'Onboarding is finished by the customer\'s own app. Overriding it is for an integrator\'s script or an agent, through the API and complete_onboarding.',
  'POST /api/v1/tenant/applications/:id/end-users/:euid/onboarding/skip':
    'Onboarding is finished by the customer\'s own app. Overriding it is for an integrator\'s script or an agent, through the API and skip_onboarding.',
};

/**
 * Routes the panel calls through a path it builds from parts, which the test
 * cannot find by searching for the whole path. Each names the panel file that
 * makes the call; the test checks the file still mentions the last segment.
 */
export const IN_THE_PANEL_AT: Readonly<Record<string, string>> = {
  'GET /api/v1/tenant/applications/:id/referrals/attributions': 'app/(authed)/applications/[id]/referrals/page.tsx',
  'GET /api/v1/tenant/applications/:id/referrals/payable': 'app/(authed)/applications/[id]/referrals/page.tsx',
};
